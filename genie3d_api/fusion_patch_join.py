"""Restricted original-triangle replacement; incompatible patches are rejected.

This is a deadline experiment, not the final base-independent patch graph.
Only a simple disk and a narrow compatible boundary may be joined.
"""
from pathlib import Path
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.ndimage import distance_transform_edt
from genie3d_api.error_formatter import ReconstructionQualityError, ReconstructionResourceError
from genie3d_api.fusion_evidence import project, render_depth

REVISION = 'original-patch-zipper-v1'


def boundary_loop(mesh, selected_faces):
    faces = mesh.faces[np.asarray(selected_faces, int)]
    if not len(faces):
        raise ReconstructionQualityError('Empty patch')
    edges = np.concatenate([faces[:, [0,1]], faces[:, [1,2]], faces[:, [2,0]]])
    _, inverse, counts = np.unique(np.sort(edges, axis=1), axis=0, return_inverse=True, return_counts=True)
    if np.any(counts > 2):
        raise ReconstructionQualityError('Patch is non-manifold')
    perimeter = edges[counts[inverse] == 1]
    vertices = np.unique(faces)
    # Euler characteristic 1 excludes handles even when there is one perimeter.
    if len(vertices) - len(counts) + len(faces) != 1:
        raise ReconstructionQualityError('Patch must be a single disk without holes')
    outgoing = dict(perimeter.tolist())
    if len(outgoing) != len(perimeter) or len(np.unique(perimeter[:,1])) != len(perimeter):
        raise ReconstructionQualityError('Patch boundary branches or has inconsistent winding')
    start = int(perimeter[:,0].min())
    loop, current = [], start
    while current not in loop:
        loop.append(current)
        if current not in outgoing:
            raise ReconstructionQualityError('Patch boundary is open')
        current = outgoing[current]
    if current != start or len(loop) != len(perimeter) or len(loop) < 3:
        raise ReconstructionQualityError('Patch must have exactly one simple boundary')
    if len(loop) > 512:
        raise ReconstructionQualityError('Boundary exceeds bounded zipper budget (512 vertices)')
    return np.asarray(loop, int)


def _zipper(vertices, outer, inner, normal, span, edge_limit):
    """Ordered dynamic-programming strip; source vertices remain fixed."""
    n,m = len(outer),len(inner)
    a,b = np.r_[outer,outer[0]],np.r_[inner,inner[0]]
    costs = np.full((n+1,m+1), np.inf)
    path = np.zeros((n+1,m+1),np.uint8)
    costs[0,0] = 0
    def prices(first,second,third):
        ids=np.stack(np.broadcast_arrays(first,second,third),axis=-1)
        shape=ids.shape[:-1];ids=ids.reshape(-1,3)
        result=np.empty(len(ids),float)
        # Geometry costs are independent of DP state. Bounded vector tiles avoid
        # hundreds of thousands of small NumPy allocations without changing cost.
        for start in range(0,len(ids),8192):
            selected=ids[start:start+8192];tri=vertices[selected]
            cross=np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0]);area=np.linalg.norm(cross,axis=1)
            lengths=np.linalg.norm(tri-np.roll(tri,1,axis=1),axis=2)
            value=np.sum(lengths**2,axis=1)
            value[(area<=span**2*1e-12)|(cross@normal<=area*.1)|(lengths.max(1)>edge_limit)]=np.inf
            duplicate=(selected[:,0]==selected[:,1])|(selected[:,0]==selected[:,2])|(selected[:,1]==selected[:,2])
            value[duplicate]=0.  # Same exact welded-vertex convention as scalar costs.
            result[start:start+len(value)]=value
        return result.reshape(shape)
    advance_a=prices(a[:-1,None],a[1:,None],b[None,:])
    advance_b=prices(a[:,None],b[None,1:],b[None,:-1])
    for i in range(n+1):
        for j in range(m+1):
            if not np.isfinite(costs[i,j]):
                continue
            if i < n:
                value = costs[i,j] + advance_a[i,j]
                if value < costs[i+1,j]: costs[i+1,j],path[i+1,j] = value,1
            if j < m:
                value = costs[i,j] + advance_b[i,j]
                if value < costs[i,j+1]: costs[i,j+1],path[i,j+1] = value,2
    if not np.isfinite(costs[n,m]):
        raise ReconstructionQualityError('No non-flipped narrow boundary strip exists')
    triangles=[]
    i,j=n,m
    while i or j:
        if path[i,j] == 1:
            tri=(a[i-1],a[i],b[j]); i-=1
        elif path[i,j] == 2:
            tri=(a[i],b[j],b[j-1]); j-=1
        else:
            raise ReconstructionQualityError('Incomplete zipper correspondence')
        if len(set(tri)) == 3: triangles.append(tri)
    return np.asarray(triangles,int).reshape(-1,3)


def _segment_hits_triangle(a,b,triangles,epsilon):
    direction=b-a
    edge1=triangles[:,1]-triangles[:,0]
    edge2=triangles[:,2]-triangles[:,0]
    cross=np.cross(direction,edge2)
    det=np.einsum('ij,ij->i',edge1,cross)
    usable=np.abs(det)>epsilon**3
    inv=np.divide(1,det,out=np.zeros_like(det),where=usable)
    offset=a-triangles[:,0]
    u=np.einsum('ij,ij->i',offset,cross)*inv
    q=np.cross(offset,edge1)
    v=(q@direction)*inv
    t=np.einsum('ij,ij->i',edge2,q)*inv
    return usable & (u>1e-8) & (v>1e-8) & (u+v<1-1e-8) & (t>1e-8) & (t<1-1e-8)


def _constrained_strip(vertices, outer, inner, normal, span, edge_limit):
    """Bounded planar annulus triangulation for nonconvex sampled collars.

    A zipper permits only triangles advancing along both contours. Concave
    contours can also require triangles with three vertices on one contour.
    Constrained edge insertion preserves every boundary segment exactly.
    """
    from scipy.spatial import Delaunay
    ids=np.r_[outer,inner]
    if len(np.unique(ids))!=len(ids):
        raise ReconstructionQualityError('Constrained collar requires separate boundaries')
    axis=np.eye(3)[np.argmin(abs(normal))]
    u=np.cross(normal,axis);u/=np.linalg.norm(u);v=np.cross(normal,u)
    points=vertices[ids];uv=np.c_[points@u,points@v]
    a,b=uv[:len(outer)],uv[len(outer):]
    if not _simple_projection(a/span*100) or not _simple_projection(b/span*100):
        raise ReconstructionQualityError('Collar has a folded planar chart')
    try:faces=Delaunay(uv).simplices.copy()
    except Exception as error:
        raise ReconstructionQualityError('Collar triangulation failed') from error
    cross=lambda a,b:a[0]*b[1]-a[1]*b[0]
    def intersects(i,j,k,l):
        if len({i,j,k,l})<4:return False
        return (cross(uv[j]-uv[i],uv[k]-uv[i])*cross(uv[j]-uv[i],uv[l]-uv[i]) < -span**4*1e-20 and
                cross(uv[l]-uv[k],uv[i]-uv[k])*cross(uv[l]-uv[k],uv[j]-uv[k]) < -span**4*1e-20)
    boundaries=[]
    for ring in (np.arange(len(outer)),len(outer)+np.arange(len(inner))):
        boundaries.extend(tuple(sorted((int(i),int(j)))) for i,j in zip(ring,np.roll(ring,-1)))
    locked=set()
    for start,end in boundaries:
        visited=set()
        for _ in range(len(ids)*4):
            edges={}
            for fi,face in enumerate(faces):
                for i,j in zip(face,np.roll(face,-1)):
                    edges.setdefault(tuple(sorted((int(i),int(j)))),[]).append(fi)
            if (start,end) in edges:
                locked.add((start,end));break
            choices=[]
            for (i,j),adjacent in edges.items():
                if (i,j) in locked or len(adjacent)!=2 or not intersects(start,end,i,j):continue
                left,right=adjacent
                k=int(next(p for p in faces[left] if p not in (i,j)))
                l=int(next(p for p in faces[right] if p not in (i,j)))
                if not intersects(i,j,k,l):continue
                state=tuple(sorted((i,j,k,l)))
                if state in visited:continue
                choices.append((intersects(start,end,k,l),state,left,right,k,l,i,j))
            if not choices:raise ReconstructionQualityError('Cannot insert exact collar constraint')
            _,state,left,right,k,l,i,j=min(choices)
            visited.add(state)
            faces[left]=[k,l,i];faces[right]=[l,k,j]
        else:raise ReconstructionQualityError('Collar constraint exceeded bounded insertion budget')
    def inside(points,ring):
        result=np.zeros(len(points),bool)
        for a,b in zip(ring,np.roll(ring,-1,axis=0)):
            if abs(b[1]-a[1])<1e-12:continue
            x=a[0]+(points[:,1]-a[1])*(b[0]-a[0])/(b[1]-a[1])
            result^=((a[1]>points[:,1])!=(b[1]>points[:,1]))&(points[:,0]<x)
        return result
    centers=uv[faces].mean(1)
    faces=faces[inside(centers,a)&~inside(centers,b)]
    edges,counts=np.unique(np.sort(np.vstack([faces[:,[0,1]],faces[:,[1,2]],faces[:,[2,0]]]),axis=1),axis=0,return_counts=True)
    if set(map(tuple,edges[counts==1]))!=set(boundaries) or np.any(counts>2):
        raise ReconstructionQualityError('Collar constraints did not yield an annulus')
    def valid_triangle(face):
        tri=points[face]
        n=np.cross(tri[1]-tri[0],tri[2]-tri[0])
        return (abs(n@normal)>np.linalg.norm(n)*.1 and
                np.linalg.norm(tri-np.roll(tri,1,axis=0),axis=1).max()<=edge_limit)
    # A planar Delaunay sliver can be nearly vertical in the actual 3D
    # scaffold. Flip its unconstrained diagonal within a convex chart quad;
    # never change either source contour or tolerate a folded triangle.
    for _ in range(len(faces)):
        bad=np.flatnonzero([not valid_triangle(face) for face in faces])
        if not len(bad):break
        repaired=False
        for fi in bad:
            face=faces[fi]
            for i,j in zip(face,np.roll(face,-1)):
                if tuple(sorted((int(i),int(j)))) in locked:continue
                neighbors=np.flatnonzero(np.sum(np.isin(faces,[i,j]),axis=1)==2)
                neighbors=neighbors[neighbors!=fi]
                if len(neighbors)!=1:continue
                neighbor=int(neighbors[0])
                k=int(next(p for p in face if p not in (i,j)))
                l=int(next(p for p in faces[neighbor] if p not in (i,j)))
                if not intersects(i,j,k,l):continue
                left,right=np.array([k,l,i]),np.array([l,k,j])
                if not valid_triangle(left) or not valid_triangle(right):continue
                faces[fi]=left;faces[neighbor]=right;repaired=True;break
            if repaired:break
        if not repaired:break
    triangles=points[faces];normals=np.cross(triangles[:,1]-triangles[:,0],triangles[:,2]-triangles[:,0])
    reverse=(normals@normal)<0;faces[reverse]=faces[reverse][:,[0,2,1]]
    normals[reverse]*=-1
    if np.any(normals@normal<=np.linalg.norm(normals,axis=1)*.1):
        bad=(normals@normal<=np.linalg.norm(normals,axis=1)*.1)
        raise ReconstructionQualityError(f'Constrained collar has {int(bad.sum())} degenerate or folded faces; '
            f'outer-only={int(np.all(faces[bad]<len(outer),axis=1).sum())}, '
            f'inner-only={int(np.all(faces[bad]>=len(outer),axis=1).sum())}')
    if np.linalg.norm(triangles-np.roll(triangles,1,axis=1),axis=2).max()>edge_limit:
        raise ReconstructionQualityError('Constrained collar exceeds narrow seam edge limit')
    return ids[faces]


def _coplanar_overlap(a,b,epsilon):
    normal=np.cross(a[1]-a[0],a[2]-a[0])
    normal/=max(np.linalg.norm(normal),epsilon**2)
    if np.max(np.abs((b-a[0])@normal))>epsilon:
        return False
    axis=int(np.argmax(np.abs(normal)))
    polygon=[p for p in np.delete(a,axis,axis=1)]
    clip=np.delete(b,axis,axis=1)
    cross=lambda u,v: u[0]*v[1]-u[1]*v[0]
    orientation=np.sign(cross(clip[1]-clip[0],clip[2]-clip[0]))
    for i in range(3):
        if not polygon: return False
        start,end=clip[i],clip[(i+1)%3]
        previous=polygon[-1]
        old=orientation*cross(end-start,previous-start)
        result=[]
        for point in polygon:
            value=orientation*cross(end-start,point-start)
            if (value>=0)!=(old>=0):
                result.append(previous+(point-previous)*old/(old-value))
            if value>=0: result.append(point)
            previous,old=point,value
        polygon=result
    if len(polygon)<3: return False
    polygon=np.asarray(polygon)
    area=abs(np.sum(polygon[:,0]*np.roll(polygon[:,1],-1)-polygon[:,1]*np.roll(polygon[:,0],-1)))*.5
    return area>epsilon**2


def validate_seam_intersections(mesh, seam_start, span, check_cancel=lambda:None):
    triangles=mesh.triangles
    lo,hi=triangles.min(1),triangles.max(1)
    eps=span*1e-8
    for index in range(seam_start,len(mesh.faces)):
        check_cancel()
        candidates=np.flatnonzero(np.all(hi>=lo[index]-eps,axis=1)&np.all(lo<=hi[index]+eps,axis=1))
        candidates=candidates[candidates<index]
        # Adjacent faces share a topological seam boundary and are allowed to touch.
        candidates=candidates[~np.isin(mesh.faces[candidates],mesh.faces[index]).any(1)]
        if not len(candidates): continue
        other=triangles[candidates]
        own=triangles[index]
        for edge in range(3):
            if _segment_hits_triangle(own[edge],own[(edge+1)%3],other,eps).any():
                raise ReconstructionQualityError('New seam intersects a retained source face')
            for triangle in other:
                if _segment_hits_triangle(triangle[edge],triangle[(edge+1)%3],own[None],eps).any():
                    raise ReconstructionQualityError('Retained source edge intersects new seam')
        if any(_coplanar_overlap(own,tri,eps) for tri in other):
            raise ReconstructionQualityError('New seam overlaps a retained source face')


def replace_surface_patch(reference, donor, recipient_faces, donor_faces, check_cancel=lambda:None, *, sampling_pitch=None):
    check_cancel()
    recipient_faces=np.asarray(recipient_faces,int)
    donor_faces=np.asarray(donor_faces,int)
    face_budget=20000 if sampling_pitch is None else 200000
    if len(recipient_faces)>face_budget or len(donor_faces)>face_budget:
        raise ReconstructionQualityError('Patch exceeds bounded 20000-face budget')
    outer=boundary_loop(reference,recipient_faces)
    inner=boundary_loop(donor,donor_faces)
    span=max(float(np.max(reference.extents)),1e-9)
    a,b=reference.vertices[outer],donor.vertices[inner]
    def distance_to_loop(points,loop):
        end=np.roll(loop,-1,axis=0)
        delta=end-loop
        difference=points[:,None,:]-loop[None,:,:]
        t=np.clip(np.sum(difference*delta[None],axis=2)/np.maximum(np.sum(delta*delta,axis=1),1e-18),0,1)
        return np.linalg.norm(difference-t[...,None]*delta[None],axis=2).min(1)
    # Curves may have different vertex densities. Vertex-to-vertex distance
    # incorrectly rejects compatible contours merely because one is denser.
    distance_a=distance_to_loop(a,b)
    distance_b=distance_to_loop(b,a)
    vertex_distance_b,match=cKDTree(a).query(b)
    edge=min(np.median(np.linalg.norm(a-np.roll(a,1,axis=0),axis=1)),
             np.median(np.linalg.norm(b-np.roll(b,1,axis=0),axis=1)))
    sampling_edge=max(edge,float(sampling_pitch or 0))
    allowance=max(.005*span,min(.025*span,3*float(sampling_pitch or 0)))
    # A sampled scaffold contour can differ by its cell diagonal plus a
    # one-cell collar. This allowance applies only to the source-owned scaffold
    # insertion, never to registration of unrelated original meshes.
    local_limit=max(2*sampling_edge,3*float(sampling_pitch or 0))
    if max(distance_a.max(),distance_b.max()) > min(local_limit,allowance):
        raise ReconstructionQualityError(f'Boundary gap {max(distance_a.max(),distance_b.max()):.6g} exceeds sampling compatibility limit {min(local_limit,allowance):.6g}')
    normal_a=np.average(reference.face_normals[recipient_faces],axis=0,weights=reference.area_faces[recipient_faces])
    normal_b=np.average(donor.face_normals[donor_faces],axis=0,weights=donor.area_faces[donor_faces])
    normal_a/=max(np.linalg.norm(normal_a),1e-12)
    normal_b/=max(np.linalg.norm(normal_b),1e-12)
    if normal_a@normal_b < np.cos(np.deg2rad(30)):
        raise ReconstructionQualityError('Boundary surface normals differ by more than 30 degrees')
    inner=np.roll(inner,-int(np.argmin(np.linalg.norm(b-a[0],axis=1))))
    vertices=np.vstack([reference.vertices,donor.vertices])
    donor_map=np.arange(len(donor.vertices))+len(reference.vertices)
    # Weld only geometrically coincident boundary vertices, never patch interiors.
    close=vertex_distance_b<span*1e-8
    donor_map[np.asarray(boundary_loop(donor,donor_faces))[close]]=outer[match[close]]
    # Longitudinal edges must accommodate both unchanged source contours.
    # Using the finer contour's median rejects every triangle spanning an
    # existing coarse edge, even when the transverse contour gap is valid.
    longitudinal=max(np.linalg.norm(a-np.roll(a,1,axis=0),axis=1).max(),
                     np.linalg.norm(b-np.roll(b,1,axis=0),axis=1).max())
    edge_limit=max(longitudinal+2*max(distance_a.max(),distance_b.max()),.02*span)
    try:
        seam=_zipper(vertices,outer,donor_map[inner],normal_a,span,edge_limit)
        seam_method='ordered zipper'
    except ReconstructionQualityError:
        if sampling_pitch is None:raise
        seam=_constrained_strip(vertices,outer,donor_map[inner],normal_a,span,edge_limit)
        seam_method='constrained sampled collar'
    keep=np.ones(len(reference.faces),bool)
    keep[recipient_faces]=False
    faces=np.vstack([reference.faces[keep],donor_map[donor.faces[donor_faces]],seam])
    joined=trimesh.Trimesh(vertices,faces,process=False)
    seam_start=int(keep.sum())+len(donor_faces)
    validate_seam_intersections(joined,seam_start,span,check_cancel)
    if not joined.is_watertight or not joined.is_winding_consistent:
        raise ReconstructionQualityError('Replacement did not yield closed consistently wound topology')
    provenance=np.r_[np.zeros(keep.sum(),int),np.ones(len(donor_faces),int),np.full(len(seam),2)]
    original_faces=np.r_[np.flatnonzero(keep),donor_faces,np.full(len(seam),-1)]
    # Exact originals survive; no finishing deformation is applied.
    exterior_unchanged=bool(np.array_equal(joined.triangles[provenance==0],reference.triangles[keep]))
    boundary_set=set(boundary_loop(donor,donor_faces))
    core=~np.isin(donor.faces[donor_faces],list(boundary_set)).any(1)
    if not core.any() or not keep.any():
        raise ReconstructionQualityError('Replacement must retain an interior donor feature and recipient exterior')
    donor_core_unchanged=bool(np.array_equal(joined.triangles[provenance==1][core],donor.triangles[donor_faces][core]))
    return joined,dict(revision=REVISION,accepted=exterior_unchanged and donor_core_unchanged,
        visual_review='pending',contributors=2,seam_method=seam_method,recipient_faces_preserved=int(keep.sum()),
        donor_faces_preserved=len(donor_faces),donor_core_faces=int(core.sum()),transition_faces=len(seam),
        exterior_unchanged=exterior_unchanged,donor_core_unchanged=donor_core_unchanged,
        maximum_boundary_gap=float(max(distance_a.max(),distance_b.max())),
        face_source=provenance,original_face_index=original_faces)


def _face_scores(mesh, source, evidence, check_cancel):
    """Soft photographic costs on original faces; uncertain depth never edits them."""
    from genie3d_api.fusion_seamless import _photo_samples
    scores=np.zeros(len(mesh.faces))
    if evidence.prior_assisted and evidence.prior_assisted[source]:
        return scores
    camera=-evidence.extrinsics[source,:3,:3].T@evidence.extrinsics[source,:3,3]
    centers,normals=mesh.triangles_center,mesh.face_normals
    for start in range(0,len(centers),16384):
        check_cancel()
        pts=centers[start:start+16384]
        ray=camera-pts
        angle=np.sum(normals[start:start+len(pts)]*ray,axis=1)/np.maximum(np.linalg.norm(ray,axis=1),1e-9)
        z,d,conf,valid,population=_photo_samples(pts,source,evidence)
        score=np.maximum(angle,0)**2 * np.minimum(conf/max(float(np.median(population)) if len(population) else 1.,1e-9),2)
        residual=np.zeros(len(pts)); weights=np.zeros(len(pts))
        seen=set()
        for other,identity in enumerate(evidence.source_ids):
            if identity in seen or (evidence.prior_assisted and evidence.prior_assisted[other]): continue
            seen.add(identity)
            zz,dd,cc,ok,_=_photo_samples(pts,other,evidence)
            # Hidden points do not receive a contradictory cost. Visible
            # disagreement is soft so DA3 uncertainty cannot delete sharp detail.
            ok &= zz <= dd*1.08
            rr=np.minimum(np.abs(zz-dd)/np.maximum(dd,1e-9),.25)
            residual += np.where(ok,rr,0)
            weights += ok
        score *= np.exp(-25*np.divide(residual,weights,out=np.full(len(pts),.15),where=weights>0))
        scores[start:start+len(pts)]=np.where(valid & (angle>.25),np.nan_to_num(score),0)
    return scores


def _pixels(points, source, evidence):
    h,w=evidence.depth.shape[1:]
    uv,z=project(points,evidence.intrinsics[source],evidence.extrinsics[source])
    xy=np.rint(np.clip(np.nan_to_num(uv,nan=-1),-1,max(h,w))).astype(int)
    valid=np.isfinite(uv).all(1)&(z>0)&(xy[:,0]>=0)&(xy[:,0]<w)&(xy[:,1]>=0)&(xy[:,1]<h)
    return xy,z,valid


def _simple_projection(points):
    """Reject folded/self-touching boundary charts without another dependency."""
    points=np.asarray(points)
    ends=np.roll(points,-1,axis=0)
    if not np.isfinite(points).all() or np.min(np.linalg.norm(ends-points,axis=1))<1e-7:
        return False
    area=abs(np.sum(points[:,0]*ends[:,1]-points[:,1]*ends[:,0]))*.5
    if area<4: return False
    cross=lambda u,v:u[...,0]*v[...,1]-u[...,1]*v[...,0]
    for i in range(len(points)):
        ids=np.arange(i+2,len(points))
        if i==0: ids=ids[ids<len(points)-1]
        a,b=points[i],ends[i]
        c,d=points[ids],ends[ids]
        lo=np.maximum(np.minimum(a,b),np.minimum(c,d))
        hi=np.minimum(np.maximum(a,b),np.maximum(c,d))
        overlaps=np.all(lo<=hi+1e-8,axis=1)
        first=cross(b-a,c-a)*cross(b-a,d-a)
        second=cross(d-c,a-c)*cross(d-c,b-c)
        if np.any(overlaps&(first<=1e-12)&(second<=1e-12)): return False
    return True


def propose_regional_join(meshes, source_indices, evidence, artifact_dir, check_cancel=lambda:None):
    """One highest-ranked eligible connected patch; no default route promotion."""
    import psutil
    from PIL import Image, ImageDraw
    if len(meshes)!=len(source_indices) or len(meshes)<2:
        raise ReconstructionQualityError('Patch experiment needs matched sources for two candidates')
    directory=Path(artifact_dir)
    directory.mkdir(parents=True,exist_ok=True)
    reference=meshes[0]
    reference_score=_face_scores(reference,source_indices[0],evidence,check_cancel)
    attempts=[]
    h,w=evidence.depth.shape[1:]
    seen={evidence.source_ids[source_indices[0]]}
    for number in sorted(range(1,len(meshes)),key=lambda i:evidence.source_ids[source_indices[i]]):
        check_cancel()
        source=source_indices[number]
        identity=evidence.source_ids[source]
        if identity in seen or (evidence.prior_assisted and evidence.prior_assisted[source]): continue
        seen.add(identity)
        donor=meshes[number]
        try:
            donor_score=_face_scores(donor,source,evidence,check_cancel)
            rxy,rz,rvalid=_pixels(reference.triangles_center,source,evidence)
            dxy,dz,dvalid=_pixels(donor.triangles_center,source,evidence)
            rd=render_depth(reference,evidence.intrinsics[source],evidence.extrinsics[source],(h,w))
            dd=render_depth(donor,evidence.intrinsics[source],evidence.extrinsics[source],(h,w))
            rx,ry=np.clip(rxy[:,0],0,w-1),np.clip(rxy[:,1],0,h-1)
            dx,dy=np.clip(dxy[:,0],0,w-1),np.clip(dxy[:,1],0,h-1)
            rvalid &= (rd[ry,rx]>0)&(abs(rz-rd[ry,rx])<=.005*rd[ry,rx])
            dvalid &= (dd[dy,dx]>0)&(abs(dz-dd[dy,dx])<=.005*dd[dy,dx])
            image_score=np.zeros((h,w))
            np.maximum.at(image_score,(ry[rvalid],rx[rvalid]),reference_score[rvalid])
            # Face-center costs are sparse in image space. Interpolate costs
            # within the actual rendered footprint, never geometry or depth.
            positive=image_score>0
            if positive.any():
                distance,nearest=distance_transform_edt(~positive,return_indices=True)
                centers=rxy[rvalid]
                spacing=float(np.median(cKDTree(centers).query(centers,k=2)[0][:,1])) if len(centers)>1 else 1.
                fill=(rd>0)&(distance<=max(2.,2*spacing))
                image_score[fill]=image_score[nearest[0][fill],nearest[1][fill]]
            improvement=donor_score-image_score[dy,dx]
            eligible=dvalid&(donor_score>0)&(image_score[dy,dx]>0)&(improvement>.1*np.maximum(image_score[dy,dx],.01))
            adjacency=donor.face_adjacency
            edges=adjacency[eligible[adjacency].all(1)]
            graph=coo_matrix((np.ones(len(edges)*2),(np.r_[edges[:,0],edges[:,1]],np.r_[edges[:,1],edges[:,0]])),
                             shape=(len(donor.faces),len(donor.faces))).tocsr()
            _,labels=connected_components(graph,directed=False)
            ids=np.flatnonzero(eligible)
            if not len(ids): raise ReconstructionQualityError('No visible overlapping donor region improves photographic costs')
            unique,counts=np.unique(labels[ids],return_counts=True)
            ranked=[]
            for label,count in zip(unique,counts):
                if count<30 or count>20000: continue
                selected=ids[labels[ids]==label]
                ranked.append((float(np.sum(improvement[selected]*donor.area_faces[selected])),label,selected))
            if not ranked: raise ReconstructionQualityError('No connected region fits the 30–20000 face budget')
            _,_,selected=max(ranked,key=lambda item:(item[0],-item[1]))
            loop=boundary_loop(donor,selected)
            uv,z=project(donor.vertices[loop],evidence.intrinsics[source],evidence.extrinsics[source])
            if np.any(z<=0): raise ReconstructionQualityError('Patch projection crosses camera plane')
            # Reject non-simple image footprints before rasterizing ownership.
            if not _simple_projection(uv):
                raise ReconstructionQualityError('Patch camera chart folds or has negligible coverage')
            footprint=Image.new('1',(w,h))
            ImageDraw.Draw(footprint).polygon([tuple(p) for p in uv],fill=1)
            inside=np.asarray(footprint,dtype=bool)
            recipient=np.flatnonzero(rvalid&inside[ry,rx])
            joined,report=replace_surface_patch(reference,donor,recipient,selected,check_cancel)
            sources=report.pop('face_source'); original_ids=report.pop('original_face_index')
            np.savez_compressed(directory/'patch-provenance.npz',face_source=sources,original_face_index=original_ids,
                                source_indices=np.array([source_indices[0],source]))
            joined.export(directory/'regional-proposal.glb')
            report.update(reference_source_id=evidence.source_ids[source_indices[0]],donor_source_id=identity,
                          proposal_asset='regional-proposal.glb',attempts=attempts,
                          summary='Original interiors retained; photographic and visual review required.')
            return joined,report
        except ReconstructionQualityError as error:
            attempts.append(dict(source_id=identity,reason=str(error)))
        finally:
            del donor
    report=dict(revision=REVISION,accepted=False,visual_review='pending',contributors=1,attempts=attempts,
                rejection_reasons=['No compatible regional replacement found'],proposal_asset=None)
    return reference,report
