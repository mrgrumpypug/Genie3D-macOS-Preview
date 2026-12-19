"""Automatic source-preserving assembly in the photographic world frame.

Distance/cost buffers live on SSD. A symmetric coherent field supplies only a
scaffold; compatible original triangle cores replace its resampled interiors.
No preferred whole-model surface participates in ownership decisions.
"""
from pathlib import Path
import gc
import hashlib
import json
import shutil
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from genie3d_api.error_formatter import ReconstructionQualityError, ReconstructionResourceError
from genie3d_api.fusion_evidence import EvidenceBundle, backproject, project, render_depth, evaluate_mesh
from genie3d_api.fusion_buffers import DiskMeshes, save_geometry
from genie3d_api.fusion_patch_join import _face_scores, _pixels, _simple_projection, boundary_loop, replace_surface_patch

REVISION='automatic-original-regions-v1'
TILE=8192


def _reserve():
    """Legacy checkpoint hook; no arbitrary host-RAM reservation is applied."""


class CompactSurface:
    def __init__(self,mesh):
        triangles=np.array(mesh.triangles,dtype=np.float32)
        # Generated meshes can contain zero-area triangles (including faces
        # collapsed by compact precision). They cannot define a distance or
        # barycentric normal. Keep the originals immutable, exclude only these
        # query primitives, and retain the original face-index mapping.
        precise=triangles.astype(float)
        area=np.linalg.norm(np.cross(precise[:,1]-precise[:,0],precise[:,2]-precise[:,0]),axis=1)
        valid=np.isfinite(precise).all((1,2))&(area>max(float(max(mesh.extents))**2*1e-14,1e-20))
        self.original_face_index=np.flatnonzero(valid)
        self.excluded_query_faces=int(np.count_nonzero(~valid))
        if not valid.any():raise ReconstructionQualityError('Surface has no nondegenerate distance-query primitives')
        self.triangles=triangles[valid]
        self.faces=np.array(mesh.faces[valid],dtype=np.int32)
        self.normals=np.array(mesh.vertex_normals,dtype=np.float32)
        self.tree=cKDTree(np.asarray(self.triangles.mean(1),dtype=np.float64))
        self.radius=float(np.linalg.norm(self.triangles-self.triangles.mean(1)[:,None],axis=2).max())

    def _sample_exact(self,points):
        count=min(8,len(self.triangles))
        _,ids=self.tree.query(points,k=count,workers=1)
        ids=np.asarray(ids).reshape(len(points),count)
        repeated=np.repeat(points,count,axis=0)
        closest=trimesh.triangles.closest_point(self.triangles[ids.ravel()].astype(float),repeated)
        delta=(repeated-closest).reshape(len(points),count,3)
        squared=np.sum(delta*delta,axis=2)
        best=squared.argmin(1); row=np.arange(len(points)); matched=ids[row,best]
        selected=closest.reshape(len(points),count,3)[row,best]
        bary=trimesh.triangles.points_to_barycentric(self.triangles[matched].astype(float),selected)
        normal=np.sum(self.normals[self.faces[matched]]*bary[...,None],axis=1)
        sign=np.where(np.sum(delta[row,best]*normal,axis=1)>=0,1.,-1.)
        result=(np.sqrt(squared[row,best])*sign).astype(np.float32)
        if not np.isfinite(result).all():raise ReconstructionQualityError('Surface distance query produced nonfinite geometry')
        return result,self.original_face_index[matched]

    def prepare_band(self,origin,pitch,shape,check_cancel):
        # Far from a surface only the coarse signed field is needed. Fine
        # triangle queries are reserved for a conservative extraction band.
        # This reduces empty-space work without reducing output resolution.
        self.origin=origin;self.pitch=pitch
        self.stride=max(1,int(np.ceil(max(shape)/64)))
        self.coarse_shape=tuple((np.ceil((np.asarray(shape)-1)/self.stride).astype(int)+1).tolist())
        count=int(np.prod(self.coarse_shape))
        values=np.empty(count,np.float32);faces=np.empty(count,np.int32)
        for start in range(0,count,TILE):
            check_cancel()
            stop=min(start+TILE,count)
            points,_=_points(start,stop,self.coarse_shape,origin,pitch*self.stride)
            values[start:stop],faces[start:stop]=self._sample_exact(points)
        self.coarse_values=values.reshape(self.coarse_shape)
        self.coarse_faces=faces.reshape(self.coarse_shape)

    def sample(self,points):
        from scipy.ndimage import map_coordinates
        coordinates=((points-self.origin)/(self.pitch*self.stride)).T
        values=map_coordinates(self.coarse_values,coordinates,order=1,mode='nearest',prefilter=False)
        faces=map_coordinates(self.coarse_faces,coordinates,order=0,mode='nearest',prefilter=False)
        # Include a coarse-cell diagonal and maximum triangle radius. All
        # potential zero crossings and two-cell joins receive fine queries.
        near=abs(values)<=8*self.pitch+np.sqrt(3)*self.pitch*self.stride+self.radius
        if near.any():values[near],faces[near]=self._sample_exact(points[near])
        return values,faces


def _read(path,shape,selection):
    mapped=np.memmap(path,dtype=np.float32,mode='r',shape=shape)
    result=np.array(mapped[selection],copy=True)
    mapped._mmap.close()
    return result


def _points(start,stop,shape,origin,pitch):
    indices=np.array(np.unravel_index(np.arange(start,stop),shape)).T
    return origin+indices*pitch,indices


def _coherent_owners(distances,quality,pitch,span,check_cancel):
    # Costs are photographic fit; compatibility discourages changing surfaces
    # where their geometry disagrees. Stable identity ordering handles ties.
    median=np.median(distances,axis=0)
    unary=-np.log(np.maximum(quality,.001))+np.abs(distances-median)/(span*.03)
    labels=unary.argmin(0)
    for _ in range(4):
        check_cancel()
        costs=unary.copy()
        for axis in range(3):
            for direction in (-1,1):
                neighbor=np.roll(labels,direction,axis=axis)
                neighbor_distance=np.take_along_axis(distances,neighbor[None],axis=0)[0]
                for source in range(len(distances)):
                    mismatch=np.maximum(np.abs(distances[source]-neighbor_distance)-2*pitch,0)/max(pitch,1e-9)
                    penalty=np.where(neighbor!=source,.12+.08*np.minimum(mismatch,10),0)
                    boundary=[slice(None)]*3; boundary[axis]=0 if direction==1 else -1
                    penalty[tuple(boundary)]=0
                    costs[source]+=penalty
        updated=costs.argmin(0)
        if np.array_equal(updated,labels): break
        labels=updated
    return labels,quality.max(0)


def _bounds(meshes,evidence):
    bounds=[]
    records=[]
    for number,mesh in enumerate(meshes):
        digest=hashlib.sha256(np.asarray(mesh.vertices).tobytes()+np.asarray(mesh.faces).tobytes()).hexdigest()
        bounds.append(mesh.bounds.copy()); records.append(digest)
        del mesh
    bounds=np.asarray(bounds)
    lo,hi=bounds[:,0].min(0),bounds[:,1].max(0)
    measured=[]
    seen=set()
    for i,identity in enumerate(evidence.source_ids):
        if identity in seen or (evidence.prior_assisted and evidence.prior_assisted[i]): continue
        seen.add(identity)
        valid=evidence.masks[i]&np.isfinite(evidence.depth[i])&(evidence.depth[i]>0)&np.isfinite(evidence.confidence[i])&(evidence.confidence[i]>0)
        ids=np.flatnonzero(valid)
        if len(ids):
            points=backproject(evidence.depth[i],evidence.intrinsics[i],evidence.extrinsics[i]).reshape(-1,3)
            measured.append(points[ids[::max(1,len(ids)//5000)]])
    if not measured: raise ReconstructionQualityError('No independent photographic structure')
    observed=np.vstack(measured)
    observed_lo,observed_hi=np.percentile(observed,[1,99],axis=0)
    span=max(float(np.max(hi-lo)),1e-9)
    if np.linalg.norm((lo+hi-observed_lo-observed_hi)/2)>span*.5:
        raise ReconstructionQualityError('Registered surfaces disagree with photographic coordinate frame')
    return lo,hi,records,dict(photographic_bounds=[observed_lo.tolist(),observed_hi.tolist()],
        photographic_frame='raw DA3/OpenCV world; no independent centering/scaling/upright transform',physical_scale='uncalibrated')


def _owners_at(points,labels,shape,origin,pitch,stride):
    # The fine field assigns labels with coordinates//stride. Rounding a
    # surface point first can move it across that ownership boundary.
    indices=np.floor((points-origin)/pitch+1e-6).astype(int)
    indices=np.clip(indices,0,np.asarray(shape)-1)//stride
    indices=np.minimum(indices,np.asarray(labels.shape)-1)
    return labels[tuple(indices.T)]


def _stable_ownership(points,source,labels,shape,origin,pitch,stride):
    """Keep original cores out of the two-cell field transition neighborhood."""
    stable=_owners_at(points,labels,shape,origin,pitch,stride)==source
    for axis in range(3):
        for direction in (-1,1):
            neighbor=points.copy();neighbor[:,axis]+=direction*3*pitch
            stable&=_owners_at(neighbor,labels,shape,origin,pitch,stride)==source
    return stable


def _source_scores(mesh,photo,evidence,pitch,check_cancel):
    """A conditioned photo never grants ownership to its hidden/back surface."""
    from genie3d_api.fusion_seamless import _photo_samples
    scores=_face_scores(mesh,photo,evidence,check_cancel)
    h,w=evidence.depth.shape[1:]
    rendered=render_depth(mesh,evidence.intrinsics[photo],evidence.extrinsics[photo],(h,w))
    for start in range(0,len(mesh.faces),TILE):
        check_cancel()
        points=mesh.triangles_center[start:start+TILE]
        xy,z,valid=_pixels(points,photo,evidence)
        x,y=np.clip(xy[:,0],0,w-1),np.clip(xy[:,1],0,h-1)
        _,depth,_,measured,_=_photo_samples(points,photo,evidence)
        tolerance=np.maximum(.005*depth,2*pitch)
        valid&=measured&(rendered[y,x]>0)&(abs(z-rendered[y,x])<=tolerance)
        valid&=abs(z-depth)<=np.maximum(.03*depth,2*pitch)
        scores[start:start+len(points)]*=valid
    return scores


def _validate_photographs(result,meshes,evidence,pitch,check_cancel):
    """Every independent view is compared with its best prior fit.

    A baseline is validation evidence, never a whole-object ownership choice.
    Depth rasterization has a measured extraction-pitch uncertainty; the
    allowance is capped at one percent of camera depth and reported per view.
    """
    baselines={}
    for mesh in meshes:
        check_cancel();_reserve()
        quality=evaluate_mesh(mesh,evidence,resolution=128)
        for view in quality['views']:
            sid=view['source_id']
            photo=evidence.source_ids.index(sid)
            if evidence.prior_assisted and evidence.prior_assisted[photo]:continue
            objective=1-view['silhouette_iou']+view['depth_residual']
            if sid not in baselines or objective<baselines[sid][0]:
                baselines[sid]=(objective,view)
        del mesh;gc.collect()
    quality=evaluate_mesh(result,evidence,resolution=128)
    checks=[]
    for view in quality['views']:
        sid=view['source_id']
        if sid not in baselines:continue
        before=baselines[sid][1]
        photo=evidence.source_ids.index(sid)
        d=evidence.depth[photo]
        valid=evidence.masks[photo]&np.isfinite(d)&(d>0)
        if not valid.any():continue
        allowance=min(.01,2*pitch/float(np.median(d[valid])))
        passed=(view['silhouette_iou']>=before['silhouette_iou']-.01 and
                view['depth_residual']<=before['depth_residual']*1.02+allowance)
        checks.append(dict(source_id=sid,before=before,after=view,
                           extraction_depth_allowance=allowance,passed=bool(passed)))
    return quality,checks,bool(checks and all(c['passed'] for c in checks))


def _inside_polygon(points,boundary):
    """Continuous camera-chart footprint; image-pixel rounding is not topology."""
    inside=np.zeros(len(points),bool)
    x,y=points[:,0],points[:,1]
    for a,b in zip(boundary,np.roll(boundary,-1,axis=0)):
        crossing=(a[1]>y)!=(b[1]>y)
        if abs(b[1]-a[1])<1e-12: continue
        at=a[0]+(y-a[1])*(b[0]-a[0])/(b[1]-a[1])
        inside ^= crossing&(x<at)
    return inside


def _near_polygon(points,boundary,margin):
    end=np.roll(boundary,-1,axis=0);segments=end-boundary
    squared=np.maximum(np.sum(segments*segments,axis=1),1e-18)
    result=np.zeros(len(points),bool)
    if not len(boundary) or margin<0:return result
    # Any segment within margin has its midpoint within margin+half_length.
    # This conservative bound prunes distant scaffold vertices without changing
    # exact segment-distance decisions or allocating vertex x contour matrices.
    midpoints=(boundary+end)*.5;tree=cKDTree(midpoints)
    radius=np.nextafter(margin+.5*float(np.sqrt(squared).max()),np.inf)
    for start in range(0,len(points),8192):
        tile=points[start:start+8192];finite=np.flatnonzero(np.isfinite(tile).all(1))
        near=tree.query(tile[finite],workers=1)[0]<=radius
        ids=finite[near]
        if not len(ids):continue
        neighbors=tree.query_ball_point(tile[ids],radius,workers=1)
        for index,candidates in zip(ids,neighbors):
            if not len(candidates):continue
            candidates=np.asarray(candidates,int)
            difference=tile[index]-boundary[candidates]
            along=np.clip(np.sum(difference*segments[candidates],axis=1)/squared[candidates],0,1)
            distance=np.sum((difference-along[:,None]*segments[candidates])**2,axis=1)
            result[start+index]=bool(np.any(distance<=margin**2))
    return result


def _disk_regions(mesh,eligible,scores,check_cancel,attempt_budget=6):
    """Grow source cores while preserving disk topology, rather than capping holes.

    No vertex is changed. Faces joining a loop around an actual opening or a
    selection hole remain available for another core. Budgets limit work, not
    the relative contributions of photographic sources.
    """
    import heapq
    # Source geometry is immutable during growth. Plain local views avoid
    # repeated Trimesh tracked-array hash verification inside every neighbor step.
    faces=np.asarray(mesh.faces);centers=np.asarray(mesh.triangles_center)
    adjacency=[[] for _ in range(len(faces))]
    for a,b in mesh.face_adjacency:
        if eligible[a] and eligible[b]:adjacency[a].append(int(b));adjacency[b].append(int(a))
    used=np.zeros(len(faces),bool);regions=[]
    ranking=np.lexsort((np.arange(len(scores)),-scores))
    for seed in ranking:
        if not eligible[seed] or used[seed]:continue
        check_cancel()
        chosen=[];chosen_set=set();boundary=set();vertices=set();queue=[(0.,int(seed))]
        distances={int(seed):0.}
        while queue and len(chosen)<20000:
            distance,face=heapq.heappop(queue)
            if face in chosen_set or used[face]:continue
            tri=faces[face]
            edges={tuple(sorted((int(a),int(b)))) for a,b in zip(tri,np.roll(tri,-1))}
            shared=edges&boundary;new_vertices=set(map(int,tri))-vertices
            if chosen and not ((len(shared)==1 and len(new_vertices)==1) or
                               (len(shared)==2 and len(new_vertices)==0)):continue
            updated=boundary^edges
            if len(updated)>512:continue
            degree={}
            for a,b in updated:degree[a]=degree.get(a,0)+1;degree[b]=degree.get(b,0)+1
            if any(v!=2 for v in degree.values()):continue
            boundary=updated;vertices.update(map(int,tri));chosen.append(face);chosen_set.add(face)
            for neighbor in adjacency[face]:
                if neighbor in chosen_set or used[neighbor]:continue
                length=float(np.linalg.norm(centers[neighbor]-centers[face]))
                next_distance=distance+length
                distances[neighbor]=min(distances.get(neighbor,np.inf),next_distance)
                # Geodesic growth creates compact cores rather than following
                # noisy score peaks into long slivers. A topology-rejected face
                # can be reconsidered after another neighbor is added.
                heapq.heappush(queue,(distances[neighbor],neighbor))
        if len(chosen)<12:
            used[seed]=True;continue
        selected=np.asarray(chosen,int);used[selected]=True
        regions.append(selected)
        yield selected
        if len(regions)>=attempt_budget:break


def _free_space_setup(evidence):
    from scipy.ndimage import distance_transform_edt
    records=[];seen=set()
    for photo,identity in enumerate(evidence.source_ids):
        if identity in seen or (evidence.prior_assisted and evidence.prior_assisted[photo]):continue
        seen.add(identity)
        valid=evidence.masks[photo]&np.isfinite(evidence.depth[photo])&(evidence.depth[photo]>0)&np.isfinite(evidence.confidence[photo])
        if not valid.any():continue
        records.append((photo,distance_transform_edt(~evidence.masks[photo]),
                        float(np.median(evidence.confidence[photo][valid]))))
    return records


def _observed_free_space(points,evidence,pitch,records):
    """Two independent photographs can veto confidently empty space.

    This carves the shared raw photographic frame; no separate normalized hull
    enters assembly. Behind-surface space remains uncertain, not free space.
    """
    h,w=evidence.depth.shape[1:];votes=np.zeros(len(points),np.uint8)
    for photo,outside_distance,median_confidence in records:
        uv,z=project(points,evidence.intrinsics[photo],evidence.extrinsics[photo])
        xy=np.rint(np.clip(np.nan_to_num(uv,nan=-1),-1,max(h,w))).astype(int)
        valid=np.isfinite(uv).all(1)&(z>0)&(xy[:,0]>=0)&(xy[:,0]<w)&(xy[:,1]>=0)&(xy[:,1]<h)
        x,y=np.clip(xy[:,0],0,w-1),np.clip(xy[:,1],0,h-1)
        d=evidence.depth[photo,y,x];conf=evidence.confidence[photo,y,x]
        margin=np.maximum(2,3*pitch*max(evidence.intrinsics[photo,0,0],evidence.intrinsics[photo,1,1])/np.maximum(z,1e-9))
        outside=outside_distance[y,x]>margin
        front=(evidence.masks[photo,y,x]&np.isfinite(d)&(d>0)&np.isfinite(conf)&
               (conf>=median_confidence*.5)&(z<d-np.maximum(.03*d,3*pitch)))
        votes+=valid&(outside|front)
    return votes>=2


def _required_core_faces(mesh,eligible,pitch):
    """Owned observed interiors must survive; source shares are never quotas."""
    adjacency=mesh.face_adjacency
    changed=adjacency[eligible[adjacency[:,0]]!=eligible[adjacency[:,1]]]
    boundary=np.unique(changed)
    counts=np.bincount(mesh.edges_unique_inverse)
    open_faces=np.unique(mesh.edges_face[counts[mesh.edges_unique_inverse]!=2])
    boundary=np.union1d(boundary,open_faces)
    selected=np.flatnonzero(eligible)
    if not len(boundary):return selected
    distance=cKDTree(mesh.triangles_center[boundary]).query(mesh.triangles_center[selected],workers=1)[0]
    return selected[distance>3*pitch]


def _insert_cores(scaffold,meshes,indices,evidence,labels,shape,origin,pitch,stride,check_cancel,diagnostic_dir=None,log=lambda m:None):
    owner=_owners_at(scaffold.triangles_center,labels,shape,origin,pitch,stride)
    original_source=np.full(len(scaffold.faces),-1,int)
    original_face=np.full(len(scaffold.faces),-1,int)
    attempts=[]; core_reports=[];requirements=[]
    h,w=evidence.depth.shape[1:]
    for source,photo in enumerate(indices):
        log(f'Testing original-region joins {source+1}/{len(indices)}')
        check_cancel(); _reserve()
        mesh=meshes[source]
        scores=_source_scores(mesh,photo,evidence,pitch,check_cancel)
        center_owner=_owners_at(mesh.triangles_center,labels,shape,origin,pitch,stride)
        camera=-evidence.extrinsics[photo,:3,:3].T@evidence.extrinsics[photo,:3,3]
        ray=camera-mesh.triangles_center
        facing=np.sum(mesh.face_normals*ray,axis=1)/np.maximum(np.linalg.norm(ray,axis=1),1e-9)
        # Face centers define coherent topology. Requiring every vertex/pixel
        # sample to pass produces artificial holes at cost-grid boundaries.
        # Strongly facing cores avoid grazing occlusion contours; regional
        # evidence is checked below, and support remains separate provenance.
        eligible=_stable_ownership(mesh.triangles_center,source,labels,shape,origin,pitch,stride)&(facing>.55)&(scores>.02)
        requirements.append(_required_core_faces(mesh,eligible,pitch))
        edges=mesh.face_adjacency
        edges=edges[eligible[edges].all(1)]
        graph=coo_matrix((np.ones(len(edges)*2),(np.r_[edges[:,0],edges[:,1]],np.r_[edges[:,1],edges[:,0]])),
                         shape=(len(mesh.faces),len(mesh.faces))).tocsr()
        _,groups=connected_components(graph,directed=False)
        ids=np.flatnonzero(eligible)
        unique,counts=np.unique(groups[ids],return_counts=True)
        components=[ids[groups[ids]==g] for g,c in zip(unique,counts) if c>=12]
        components=[f for f in components if np.average(scores[f],weights=mesh.area_faces[f])>.02]
        components.sort(key=lambda f:-float(mesh.area_faces[f].sum()))
        # Prefer existing simple components, then topology-preserving pieces of
        # complex components. Never fill actual source openings to force a disk.
        simple=[]
        for selected in components[:3]:
            try:boundary_loop(mesh,selected);simple.append(selected)
            except ReconstructionQualityError:pass
        from itertools import chain,islice
        candidates=chain(simple,_disk_regions(mesh,eligible,scores,check_cancel))
        for selected in islice(candidates,6):
            check_cancel()
            stage='original core boundary'
            try:
                loop=boundary_loop(mesh,selected)
                uv,z=project(mesh.vertices[loop],evidence.intrinsics[photo],evidence.extrinsics[photo])
                if np.any(z<=0) or not _simple_projection(uv):
                    raise ReconstructionQualityError('Original core has a folded/non-simple photographic chart')
                xy,depth,valid=_pixels(scaffold.triangles_center,photo,evidence)
                x,y=np.clip(xy[:,0],0,w-1),np.clip(xy[:,1],0,h-1)
                center_uv,_=project(scaffold.triangles_center,evidence.intrinsics[photo],evidence.extrinsics[photo])
                vertex_uv,vertex_depth=project(scaffold.vertices,evidence.intrinsics[photo],evidence.extrinsics[photo])
                margin=.5*max(evidence.intrinsics[photo,0,0],evidence.intrinsics[photo,1,1])*pitch/np.median(z)
                # Subpixel collar follows the extraction uncertainty, rather
                # than an integer image-pixel dilation that has a fixed floor.
                inner_vertices=(_inside_polygon(vertex_uv,uv)|_near_polygon(vertex_uv,uv,margin))&(vertex_depth>0)
                inside=_inside_polygon(center_uv,uv)|inner_vertices[scaffold.faces].any(1)
                rendered=render_depth(scaffold,evidence.intrinsics[photo],evidence.extrinsics[photo],(h,w))
                valid&=(rendered[y,x]>0)&(abs(depth-rendered[y,x])<=max(.005*float(np.median(depth[valid])) if valid.any() else 0.,2*pitch))
                # The scaffold's nearest coarse labels may puncture an otherwise
                # simple projected disk. Ownership selected the original core;
                # its visible footprint selects the scaffold collar. Previously
                # preserved originals remain hard-protected below.
                recipient=np.flatnonzero(valid&inside)
                region=np.zeros(len(scaffold.faces),bool);region[recipient]=True
                adjacency=scaffold.face_adjacency
                related=adjacency[region[adjacency].all(1)]
                region_graph=coo_matrix((np.ones(len(related)*2),(np.r_[related[:,0],related[:,1]],np.r_[related[:,1],related[:,0]])),
                                       shape=(len(scaffold.faces),len(scaffold.faces))).tocsr()
                _,region_groups=connected_components(region_graph,directed=False)
                if len(recipient):
                    region_ids,region_counts=np.unique(region_groups[recipient],return_counts=True)
                    recipient=recipient[region_groups[recipient]==region_ids[region_counts.argmax()]]
                # Close only tiny holes in the *selection*, not holes in mesh
                # geometry. Pixel rounding can leave isolated unselected faces
                # inside the same visible disk. The outside component and all
                # previously preserved originals remain untouched.
                region[:]=False;region[recipient]=True
                outside=~region
                outside_edges=adjacency[outside[adjacency].all(1)]
                outside_graph=coo_matrix((np.ones(len(outside_edges)*2),
                    (np.r_[outside_edges[:,0],outside_edges[:,1]],np.r_[outside_edges[:,1],outside_edges[:,0]])),
                    shape=(len(scaffold.faces),len(scaffold.faces))).tocsr()
                _,outside_groups=connected_components(outside_graph,directed=False)
                outside_ids=np.flatnonzero(outside)
                group_ids,areas=np.unique(outside_groups[outside_ids],return_inverse=True)
                group_area=np.bincount(areas,weights=scaffold.area_faces[outside_ids])
                largest=group_ids[group_area.argmax()] if len(group_ids) else -1
                gap_count=0
                gap_diagnostics=[]
                for group,area in zip(group_ids,group_area):
                    if group!=largest:
                        gap=outside_ids[outside_groups[outside_ids]==group]
                        gap_diagnostics.append(dict(faces=len(gap),area=float(area),
                            inside=bool(inside[gap].all()),
                            max_depth_error=float(np.max(abs(depth[gap]-rendered[y[gap],x[gap]])))))
                    if group==largest or area>max(8*pitch**2,.01*scaffold.area_faces[recipient].sum()): continue
                    gap=outside_ids[outside_groups[outside_ids]==group]
                    if np.any(original_source[gap]>=0): continue
                    # A tiny complement island bounded by selected faces is a
                    # discretization hole even when its center lies just across
                    # the continuous chart contour. Separate mesh components
                    # are never swallowed by this operation.
                    touches=np.isin(adjacency,gap).any(1)&region[adjacency].any(1)
                    if not touches.any(): continue
                    rays=camera-scaffold.triangles_center[gap]
                    if np.any(np.sum(scaffold.face_normals[gap]*rays,axis=1)<=0): continue
                    if np.any(abs(depth[gap]-rendered[y[gap],x[gap]])>4*pitch): continue
                    region[gap]=True;gap_count+=len(gap)
                recipient=np.flatnonzero(region)
                if np.any(original_source[recipient]>=0):
                    raise ReconstructionQualityError('Replacement would modify a previously preserved original core')
                stage='scaffold collar join'
                proposal,report=replace_surface_patch(scaffold,mesh,recipient,selected,check_cancel,sampling_pitch=pitch)
                source_kind=report.pop('face_source'); face_index=report.pop('original_face_index')
                updated_source=np.full(len(proposal.faces),-1,int); updated_face=updated_source.copy()
                retained=source_kind==0; donor=source_kind==1
                updated_source[retained]=original_source[face_index[retained]]
                updated_face[retained]=original_face[face_index[retained]]
                updated_source[donor]=source; updated_face[donor]=face_index[donor]
                scaffold=proposal; original_source,original_face=updated_source,updated_face
                owner=_owners_at(scaffold.triangles_center,labels,shape,origin,pitch,stride)
                report.update(source_id=evidence.source_ids[photo])
                report['selection_gap_faces']=gap_count
                core_reports.append(report)
                break
            except ReconstructionQualityError as error:
                details={}
                if diagnostic_dir is not None:
                    target=Path(diagnostic_dir)/f'join-{source}-{len(attempts)}.npz'
                    arrays=dict(source_id=np.asarray(evidence.source_ids[photo]),photo_index=np.asarray(photo),
                        donor_triangles=mesh.triangles[selected],donor_face_indices=selected,
                        intrinsics=evidence.intrinsics[photo],extrinsics=evidence.extrinsics[photo],
                        stage=np.asarray(stage),reason=np.asarray(str(error)),pitch=np.asarray(pitch))
                    if stage=='scaffold collar join':
                        arrays['recipient_triangles']=scaffold.triangles[recipient]
                        arrays['recipient_face_indices']=recipient
                    np.savez_compressed(target,**arrays)
                if stage=='scaffold collar join' and len(recipient):
                    rf=scaffold.faces[recipient]
                    re=np.unique(np.sort(np.vstack([rf[:,[0,1]],rf[:,[1,2]],rf[:,[2,0]]]),axis=1),axis=0)
                    details=dict(recipient_faces=len(recipient),recipient_euler=int(len(np.unique(rf))-len(re)+len(rf)),
                                 selection_gaps=gap_diagnostics[:10])
                attempts.append(dict(source_id=evidence.source_ids[photo],stage=stage,reason=str(error),**details))
        # islice may stop with a live region generator. Release its mesh and
        # adjacency before loading/scoring the next source, not on reassignment.
        del candidates,simple,components,mesh,scores,graph
        gc.collect()
    preservation=[]
    for source,required in enumerate(requirements):
        retained=original_face[original_source==source]
        missing=required[~np.isin(required,retained)]
        preservation.append(dict(source_id=evidence.source_ids[indices[source]],
            required_owned_interior_faces=len(required),missing_owned_interior_faces=len(missing),
            passed=not len(missing)))
    return scaffold,original_source,original_face,core_reports,attempts,preservation


def rejoin_from_spec(spec_path,*,log=lambda m:None,progress=lambda v:None,check_cancel=lambda:None):
    """Replay with optional local-only delayed stack diagnostics."""
    spec_path=Path(spec_path).resolve()
    spec=json.loads(spec_path.read_text())
    if not spec.get('diagnostic_trace'):
        return _rejoin_verified(spec_path,log=log,progress=progress,check_cancel=check_cancel)
    import faulthandler
    with (spec_path.parent/'join-stack.txt').open('w') as trace:
        faulthandler.dump_traceback_later(30,repeat=True,file=trace)
        try:return _rejoin_verified(spec_path,log=log,progress=progress,check_cancel=check_cancel)
        finally:faulthandler.cancel_dump_traceback_later()


def _rejoin_verified(spec_path,*,log=lambda m:None,progress=lambda v:None,check_cancel=lambda:None):
    """Diagnostic-only replay of a completed, content-verified join stage."""
    spec_path=Path(spec_path).resolve();directory=spec_path.parent
    spec=json.loads(spec_path.read_text());source=Path(spec['input_directory']).resolve()
    for name,digest in spec['input_sha256'].items():
        if Path(name).name!=name:raise ValueError('Invalid replay input basename')
        check_cancel()
        if hashlib.sha256((source/name).read_bytes()).hexdigest()!=digest:
            raise ValueError(f'Replay input changed: {name}')
    _reserve()
    previous=json.loads((source/'automatic-report.json').read_text())
    inputs=json.loads((source/'automatic-spec.json').read_text())
    required=inputs['surfaces']+[inputs['evidence'],'automatic-spec.json','automatic-report.json',
                               'coherent-scaffold.glb','coherent-ownership.npz']
    if any(Path(name).name!=name or name not in spec['input_sha256'] for name in required):
        raise ValueError('Replay manifest does not verify every required input')
    if previous.get('revision')!=REVISION:raise ValueError('Unsupported replay revision')
    evidence=EvidenceBundle.load(source/inputs['evidence']);evidence.validate()
    by_identity={evidence.source_ids[photo]:(name,photo)
        for name,photo in zip(inputs['surfaces'],inputs['source_indices'])}
    order=previous['source_ids']
    if set(order)!=set(by_identity):raise ValueError('Replay source identities disagree')
    meshes=DiskMeshes([source/by_identity[identity][0] for identity in order])
    indices=[by_identity[identity][1] for identity in order]
    scaffold=trimesh.load(source/'coherent-scaffold.glb',force='mesh',process=False)
    with np.load(source/'coherent-ownership.npz',allow_pickle=False) as data:
        if data['source_ids'].tolist()!=order:raise ValueError('Replay ownership order disagrees')
        labels=data['labels'].copy();origin=data['origin'].copy();pitch=float(data['pitch']);stride=int(data['stride'])
    log('Replaying verified original-region joins; source/scaffold/evidence unchanged')
    result,owners,faces,cores,attempts,preservation=_insert_cores(scaffold,meshes,indices,evidence,labels,
        tuple(previous['grid_shape']),origin,pitch,stride,check_cancel,diagnostic_dir=directory,log=log)
    result.export(directory/'replayed-proposal.glb')
    np.savez_compressed(directory/'replayed-provenance.npz',source=owners,original_face=faces,source_ids=np.asarray(order))
    report=dict(revision=REVISION,status='diagnostic_join_replay',accepted=False,live_promoted=False,
        contributors=int(len(np.unique(owners[owners>=0]))),original_cores=cores,core_rejections=attempts,
        owned_interior_preservation=preservation,photographic_checks_completed=False,
        input_sha256=spec['input_sha256'],components=len(result.split(only_watertight=False)))
    (directory/'join-stage-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    quality,views,photo_ok=_validate_photographs(result,meshes,evidence,pitch,check_cancel)
    report.update(quality=quality,photographic_checks=views,photographic_checks_completed=True,per_view_gate_passed=photo_ok)
    (directory/'replay-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    progress(1.)
    return report


def build_automatic(meshes,source_indices,evidence,directory,resolution,check_cancel=lambda:None,progress=lambda v:None,log=lambda m:None):
    from skimage.measure import marching_cubes
    evidence.validate(); _reserve(); check_cancel()
    if len(meshes)<2 or len(meshes)!=len(source_indices):
        raise ReconstructionQualityError('Automatic reconstruction requires two registered internal surfaces')
    if any(i<0 or i>=len(evidence.depth) for i in source_indices): raise ValueError('Invalid photographic source')
    directory=Path(directory); directory.mkdir(parents=True,exist_ok=True)
    lo,hi,digests,report=_bounds(meshes,evidence)
    # Duplicate photo copies never create extra support or source contributions.
    selected=[]; seen=set()
    for i in sorted(range(len(meshes)),key=lambda i:(evidence.source_ids[source_indices[i]],digests[i])):
        identity=evidence.source_ids[source_indices[i]]
        if identity not in seen:
            seen.add(identity); selected.append(i)
    if len(selected)<2: raise ReconstructionQualityError('Photographic sources are not independent')
    if hasattr(meshes,'paths'): meshes=DiskMeshes([meshes.paths[i] for i in selected])
    else: meshes=[meshes[i] for i in selected]
    source_indices=[source_indices[i] for i in selected]
    resolution=int(resolution)
    if not 32<=resolution<=512: raise ValueError('Unsupported automatic extraction resolution')
    span=float(np.max(hi-lo)); pitch=span/resolution; origin=lo-3*pitch
    shape=tuple((np.ceil((hi-lo)/pitch).astype(int)+7).tolist()); count=int(np.prod(shape))
    if count>150_000_000: raise ReconstructionResourceError('Requested extraction exceeds bounded grid budget; no silent downgrade')
    distances=[]; qualities=[];excluded=[]
    for i,mesh in enumerate(meshes):
        check_cancel(); _reserve(); log(f'Buffering photographic surface field {i+1}/{len(meshes)} on SSD')
        scores=_source_scores(mesh,source_indices[i],evidence,pitch,check_cancel)
        field=CompactSurface(mesh)
        excluded.append(field.excluded_query_faces)
        field.prepare_band(origin,pitch,shape,check_cancel)
        del mesh; gc.collect()
        dp=directory/f'field-{i}.distance.bin'; qp=directory/f'field-{i}.quality.bin'
        d=np.memmap(dp,dtype=np.float32,mode='w+',shape=(count,))
        q=np.memmap(qp,dtype=np.float32,mode='w+',shape=(count,))
        for start in range(0,count,TILE):
            check_cancel()
            if start%(TILE*128)==0:
                _reserve();log(f'Surface field {i+1}/{len(meshes)}: {start/count:.0%}')
            stop=min(start+TILE,count)
            points,_=_points(start,stop,shape,origin,pitch)
            values,faces=field.sample(points)
            d[start:stop]=values; q[start:stop]=scores[faces]
        d.flush();q.flush();d._mmap.close();q._mmap.close()
        distances.append(dp);qualities.append(qp)
        del d,q,field,scores;gc.collect()
        progress(.5*(i+1)/len(meshes))
    stride=max(1,int(np.ceil(max(shape)/64)))
    selection=(slice(None,None,stride),)*3
    coarse_d=np.stack([_read(p,shape,selection) for p in distances])
    coarse_q=np.stack([_read(p,shape,selection) for p in qualities])
    labels,confidence=_coherent_owners(coarse_d,coarse_q,pitch,span,check_cancel)
    np.savez_compressed(directory/'coherent-ownership.npz',labels=labels,origin=origin,pitch=pitch,stride=stride,
                        source_ids=np.asarray([evidence.source_ids[i] for i in source_indices]))
    del coarse_d,coarse_q;gc.collect()
    output=directory/'assembly-field.bin'
    grid=np.memmap(output,dtype=np.float32,mode='w+',shape=(count,))
    inferred_cells=0;free_cells=0;free_records=_free_space_setup(evidence)
    for start in range(0,count,TILE):
        check_cancel()
        if start%(TILE*128)==0: _reserve()
        stop=min(start+TILE,count); points,coordinates=_points(start,stop,shape,origin,pitch)
        local=np.minimum(coordinates//stride,np.asarray(labels.shape)-1)
        owners=labels[tuple(local.T)]
        values=np.stack([_read(p,(count,),slice(start,stop)) for p in distances],axis=1)
        weights=np.zeros_like(values)
        weights[np.arange(len(owners)),owners]=1
        # Only a two-cell transition neighborhood combines fields. Region
        # interiors use one original field and will receive original triangles.
        alternate=np.zeros_like(weights)
        for axis in range(3):
            for direction in (-1,1):
                for offset in (1,2):
                    neighboring=coordinates.copy();neighboring[:,axis]+=direction*offset
                    neighboring=np.clip(neighboring,0,np.asarray(shape)-1)//stride
                    neighboring=np.minimum(neighboring,np.asarray(labels.shape)-1)
                    other=labels[tuple(neighboring.T)]
                    changed=other!=owners; ids=np.flatnonzero(changed)
                    alternate[ids,other[ids]]=np.maximum(alternate[ids,other[ids]],.5*(1-(offset-.5)/2))
        total=alternate.sum(1)
        scale=np.minimum(1,.5/np.maximum(total,1e-9))
        weights=alternate*scale[:,None]
        weights[np.arange(len(owners)),owners]=1-weights.sum(1)
        assembled=np.sum(values*weights,axis=1)
        inferred=confidence[tuple(local.T)]<.02
        assembled[inferred]=np.median(values[inferred],axis=1)
        inferred_cells+=int(inferred.sum())
        free=_observed_free_space(points,evidence,pitch,free_records)
        assembled[free]=np.maximum(assembled[free],2*pitch)
        free_cells+=int(free.sum())
        outside=np.any((coordinates==0)|(coordinates==np.asarray(shape)-1),axis=1)
        assembled[outside]=4*pitch
        grid[start:stop]=assembled
    grid.flush(); progress(.65)
    vertices,faces,_,_=marching_cubes(grid.reshape(shape),0,spacing=(pitch,)*3,allow_degenerate=False)
    grid._mmap.close();del grid;gc.collect()
    scaffold=trimesh.Trimesh(vertices+origin,faces,process=False)
    trimesh.repair.fix_normals(scaffold,multibody=True)
    if not scaffold.is_watertight: raise ReconstructionQualityError('Coherent scaffold is not closed')
    scaffold.export(directory/'coherent-scaffold.glb')
    scaffold,original_source,original_face,cores,attempts,preservation=_insert_cores(scaffold,meshes,source_indices,evidence,
        labels,shape,origin,pitch,stride,check_cancel,log=log)
    retained=np.bincount(original_source[original_source>=0],minlength=len(meshes))
    contributors=int(np.count_nonzero(retained))
    components=len(scaffold.split(only_watertight=False))
    interiors_ok=bool(preservation and all(p['passed'] for p in preservation))
    geometry_ok=bool(interiors_ok and contributors>=2 and scaffold.is_watertight and scaffold.is_winding_consistent and
        all(c['exterior_unchanged'] and c['donor_core_unchanged'] for c in cores))
    quality,view_checks,photo_ok=_validate_photographs(scaffold,meshes,evidence,pitch,check_cancel)
    np.savez_compressed(directory/'automatic-provenance.npz',source=original_source,original_face=original_face,
                        source_ids=np.asarray([evidence.source_ids[i] for i in source_indices]))
    scaffold.export(directory/'regional-proposal.glb')
    report.update(revision=REVISION,method='automatic coherent photographic regions with original triangle cores',
        accepted=geometry_ok and photo_ok,geometry_checks_passed=geometry_ok,
        per_view_gate_passed=photo_ok,photographic_checks=view_checks,quality=quality,
        contributors=contributors,components=components,resolution=resolution,pitch=pitch,
        grid_shape=list(shape),ssd_field_bytes=count*4*(2*len(meshes)+1),tile_size=TILE,
        source_ids=[evidence.source_ids[i] for i in source_indices],original_faces_by_source=retained.tolist(),
        excluded_degenerate_query_faces=excluded,
        original_cores=cores,core_rejections=attempts,inferred_volume_cells=inferred_cells,
        independently_carved_free_cells=free_cells,visual_review='pending',
        source_preservation_checked=bool(cores) and interiors_ok,owned_interior_preservation=preservation,
        seam_checks_passed=bool(cores),
        automatic_validation=dict(version=1,passed=geometry_ok and photo_ok,
            original_triangles=geometry_ok,seam_topology=geometry_ok,independent_photos=photo_ok),
        rejection_reasons=([] if geometry_ok else ['Compatible original interiors from multiple photos were not established'])+
                          ([] if photo_ok else ['Independent photographic non-regression checks failed']),
        summary=f'Automatic regional reconstruction: {contributors} preserved photographic sources; extraction {resolution}.',
        limitations='Coarse coherent ownership, simple-disk core insertion, approximate nearest-triangle fields; no trained Gaussian scene or absolute-scale guarantee')
    (directory/'automatic-report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    progress(1.)
    return scaffold,report


def assemble_from_spec(spec_path,*,log=lambda m:None,progress=lambda v:None,check_cancel=lambda:None):
    directory=Path(spec_path).resolve().parent
    spec=json.loads(Path(spec_path).read_text())
    names=spec['surfaces']+[spec['evidence']]
    if any(Path(n).name!=n for n in names): raise ValueError('Invalid automatic buffer path')
    meshes=DiskMeshes([directory/n for n in spec['surfaces']])
    evidence=EvidenceBundle.load(directory/spec['evidence'])
    _,report=build_automatic(meshes,spec['source_indices'],evidence,directory,spec['resolution'],check_cancel,progress,log)
    return report


def assemble_automatic(meshes,source_indices,evidence,artifact_dir,resolution=384,check_cancel=lambda:None,log=lambda m:None):
    """Parent keeps paths only; geometry BLAS/native allocations die with child."""
    from genie3d_api.isolated_worker import run_isolated
    directory=Path(artifact_dir).resolve();directory.mkdir(parents=True,exist_ok=True)
    names=[]
    for i in range(len(meshes)):
        check_cancel()
        target=directory/f'automatic-input-{i}.npz'
        if target.exists(): raise FileExistsError('Automatic input buffer already exists')
        if hasattr(meshes,'paths'):
            source=meshes.paths[i]
            shutil.copy2(source,target)
            visual=source.with_suffix('.visual.glb')
            if visual.is_file(): shutil.copy2(visual,target.with_suffix('.visual.glb'))
        else:
            mesh=meshes[i];save_geometry(target,mesh);del mesh
        names.append(target.name)
    evidence_name='automatic-evidence.npz'
    evidence.save(directory/evidence_name)
    spec=dict(surfaces=names,source_indices=list(source_indices),evidence=evidence_name,resolution=int(resolution))
    spec_path=directory/'automatic-spec.json'
    spec_path.write_text(json.dumps(spec,indent=2),encoding='utf-8')
    report=run_isolated('genie3d_api.fusion_automatic:assemble_from_spec',args=[str(spec_path)],
        work_dir=directory,timeout_s=900,check_cancel=check_cancel,log=log)
    return trimesh.load(directory/'regional-proposal.glb',force='mesh',process=False),report
