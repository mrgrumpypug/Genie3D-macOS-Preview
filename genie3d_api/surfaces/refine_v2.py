"""Bounded conforming quad refinement for reconstruction experiments.

This changes the control graph, not just its rendering density. It is not an
exact Catmull-Clark limit-preserving subdivision; every result needs refitting
and complete geometry validation before use.
"""
from collections import deque
import numpy as np
from .subdivision import document,validate,MAX_FACES,MAX_POINTS


def subdivide(doc):
    """One closed, smooth Catmull-Clark control level; no shape refitting."""
    topology=validate(doc)
    if topology['boundary_edges'] or doc['creases'] or doc['pins'] or doc['features']:
        raise ValueError('Subdivision qualification requires a closed unconstrained smooth cage')
    p=np.asarray(doc['points']);faces=doc['faces'];centers=p[np.asarray(faces)].mean(axis=1)
    incident=[[] for _ in p];neighbors=[set() for _ in p]
    for fi,f in enumerate(faces):
        for v in f:incident[v].append(fi)
    for a,b in topology['edges']:neighbors[a].add(b);neighbors[b].add(a)
    points=[]
    for v in range(len(p)):
        n=len(neighbors[v]);average_faces=centers[incident[v]].mean(axis=0)
        average_midpoints=(p[list(neighbors[v])]+p[v]).mean(axis=0)*.5
        points.append(((average_faces+2*average_midpoints+(n-3)*p[v])/n).tolist())
    edge_id={}
    for (a,b),entries in topology['edges'].items():
        edge_id[(a,b)]=len(points);points.append(((p[a]+p[b]+centers[[e[0] for e in entries]].sum(axis=0))*.25).tolist())
    face_start=len(points);points.extend(centers.tolist());children=[]
    for fi,f in enumerate(faces):
        for i,v in enumerate(f):
            children.append([v,edge_id[tuple(sorted((v,f[(i+1)%4])))],face_start+fi,edge_id[tuple(sorted((f[(i-1)%4],v)))]])
    result=document(points,children);result['calibration']=doc['calibration'].copy()
    if validate(result)['euler_number']!=topology['euler_number']:raise ValueError('Subdivision changed cage topology')
    return result,dict(method='Closed smooth Catmull-Clark control refinement',parent_faces=len(faces),faces=len(children),controls=len(points),
                       warning='Native limit equivalence and complete fitted geometry still require verification')


def child_locations(locations):
    """Map parent face parameters to the oriented four-child face convention."""
    rows=[]
    for face,u,v in locations:
        if u<=.5 and v<=.5:child,x,y=0,2*u,2*v
        elif u>.5 and v<=.5:child,x,y=1,2*v,2*(1-u)
        elif u>.5 and v>.5:child,x,y=2,2*(1-u),2*(1-v)
        else:child,x,y=3,2*(1-v),2*u
        rows.append((int(face)*4+child,x,y))
    return np.asarray(rows)


def plan(doc,selected):
    topology=validate(doc);faces=doc['faces'];selected=sorted(set(selected))
    if any(type(i) is not int or not 0<=i<len(faces) for i in selected):raise ValueError('Invalid refinement faces')
    keys=[[tuple(sorted((a,b))) for a,b in zip(f, f[1:]+f[:1])] for f in faces]
    incident={e:[] for e in topology['edges']}
    for fi,edges in enumerate(keys):
        for side,e in enumerate(edges):incident[e].append((fi,side))
    masks=[0]*len(faces);pending=deque();split=set()
    def add(edge):
        if edge in split:return
        split.add(edge)
        for face,side in incident[edge]:masks[face]|=1<<side;pending.append(face)
    for fi in selected:
        for e in keys[fi]:add(e)
    if topology['boundary_edges']==0:
        # Pair odd split counts along short paths in the unsplit dual graph.
        # Opposite-edge propagation can otherwise refine nearly the whole model
        # for one small feature. Removing each path toggles only its endpoints;
        # internal faces receive two splits and remain quadrangulatable.
        odd={i for i,m in enumerate(masks) if m.bit_count()%2}
        while odd:
            start=min(odd);queue=deque([start]);previous={start:None};found=None
            while queue and found is None:
                fi=queue.popleft()
                for edge in keys[fi]:
                    if edge in split:continue
                    other=next(i for i,_ in incident[edge] if i!=fi)
                    if other in previous:continue
                    previous[other]=(fi,edge)
                    if other in odd:found=other;break
                    queue.append(other)
            if found is None:raise ValueError('Cannot pair adaptive boundary parity without changing protected edges')
            current=found
            while previous[current] is not None:
                parent,edge=previous[current];add(edge);current=parent
            odd.remove(start);odd.remove(found)
    else:
        while pending:
            fi=pending.popleft();mask=masks[fi];count=mask.bit_count()
            if count==1:
                side=next(i for i in range(4) if mask&(1<<i));add(keys[fi][(side+2)%4])
            elif count==3:add(keys[fi][next(i for i in range(4) if not mask&(1<<i))])
    counts=[1 if m==0 else 4 if m==15 else 2 if m in (5,10) else 3 for m in masks]
    points=len(doc['points'])+len(split)+sum(m not in (0,5,10) for m in masks)
    return dict(masks=masks,split=sorted(split),faces=sum(counts),points=points,selected=len(selected))


def refine(doc,selected):
    if doc['creases'] or doc['pins'] or doc['features']:raise ValueError('Initial adaptive qualification requires an unconstrained freeform cage')
    info=plan(doc,selected)
    if info['faces']>MAX_FACES or info['points']>MAX_POINTS:raise ValueError('Adaptive control graph exceeds its existing budget')
    original=np.asarray(doc['points']);points=original.tolist();mid={};faces=[];parents=[]
    for a,b in info['split']:mid[(a,b)]=len(points);points.append(((original[a]+original[b])*.5).tolist())
    for fi,(f,mask) in enumerate(zip(doc['faces'],info['masks'])):
        if mask==0:children=[f.copy()]
        else:
            edges=[tuple(sorted((a,b))) for a,b in zip(f,f[1:]+f[:1])]
            if mask in (5,10):
                k=0 if mask==5 else 1;a,b,c,d=f[k:]+f[:k];m=mid[edges[k]];n=mid[edges[(k+2)%4]]
                children=[[a,m,n,d],[m,b,c,n]]
            else:
                center=len(points);points.append(original[f].mean(axis=0).tolist())
                if mask==15:
                    children=[[f[i],mid[edges[i]],center,mid[edges[(i-1)%4]]] for i in range(4)]
                else:
                    k=next(i for i in range(4) if mask&(1<<i) and mask&(1<<((i+1)%4)))
                    a,b,c,d=f[k:]+f[:k];m=mid[edges[k]];n=mid[edges[(k+1)%4]]
                    children=[[m,b,n,center],[n,c,d,center],[d,a,m,center]]
        faces.extend(children);parents.extend([fi]*len(children))
    result=document(points,faces);before=validate(doc);after=validate(result)
    if before['euler_number']!=after['euler_number'] or (before['boundary_edges']==0 and after['boundary_edges']):
        raise ValueError('Adaptive refinement changed source cage topology')
    result['calibration']=doc['calibration'].copy()
    report=dict(selected_parent_faces=info['selected'],parent_faces=len(doc['faces']),faces=len(faces),controls=len(points),
                old_control_positions_unchanged=True,parent_face=parents,source_topology_preserved=True,
                warning='Control refinement only; source fit and full surface validity still required')
    return result,report
