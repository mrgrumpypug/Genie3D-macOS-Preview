"""Oriented evidence association for nearby opposite sides of thin geometry."""
import numpy as np
from scipy.spatial import cKDTree


class OrientedTarget:
    def __init__(self,target):
        self.target=target;self.tree=cKDTree(target.triangles_center);self.extent=float(max(target.extents))

    def closest(self,points,normals):
        import trimesh
        q,d,faces=trimesh.proximity.closest_point(self.target,points)
        dot=np.einsum('ij,ij->i',normals,self.target.face_normals[faces]);bad=dot<.25;valid=np.ones(len(points),bool);retried=int(bad.sum())
        if bad.any():
            ids=np.flatnonzero(bad);p=points[ids];n=normals[ids];k=min(48,len(self.target.faces))
            _,candidates=self.tree.query(p,k=k);candidates=np.asarray(candidates).reshape(len(p),k)
            candidates=np.column_stack([faces[ids],candidates])
            triangles=self.target.triangles[candidates].reshape(-1,3,3)
            projected=trimesh.triangles.closest_point(triangles,np.repeat(p,candidates.shape[1],axis=0)).reshape(len(p),-1,3)
            cost=np.linalg.norm(projected-p[:,None,:],axis=2)
            align=np.einsum('bi,bni->bn',n,self.target.face_normals[candidates]);cost[align<.25]=np.inf
            choice=cost.argmin(axis=1);best=cost[np.arange(len(p)),choice]
            supported=np.isfinite(best)&(best<=np.maximum(d[ids]*4,self.extent*.02))
            pick=ids[supported];q[pick]=projected[np.flatnonzero(supported),choice[supported]];d[pick]=best[supported]
            valid[ids[~supported]]=False
        return q,d,valid,retried
